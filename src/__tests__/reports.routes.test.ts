// Reports center (2026-11-03): RPT-RT-001..005 on the real router + D1.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";

const TOKEN = "test-leadgen-token";
const SLOW = 30_000;
const FX = join(__dirname, "fixtures");
const ROWS = JSON.parse(readFileSync(join(FX, "lead-contacted-2026-11-02.rows.json"), "utf8")) as Record<string, any>[];
let h: AuthHarness;
let admin: string;
let member: string;
type Body = Record<string, any>;

const call = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
  h.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
const ingest = (rows: unknown[], token: string | null = TOKEN) => call("POST", "/api/ingest/daily-report", { rows }, token);
const count = async () => (await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_daily_report").first<{ n: number }>())!.n;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = TOKEN;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "morgan@westpeak.example", role: "member", client_id: 583 }));
});

describe("RPT-RT-001 ingest auth fails closed", () => {
  it("no bearer, wrong bearer, unset secret: 403 and nothing stored", async () => {
    expect((await ingest(ROWS, null)).status).toBe(403);
    expect((await ingest(ROWS, "nope")).status).toBe(403);
    h.env.LEADGEN_INGEST_TOKEN = undefined;
    expect((await ingest(ROWS, TOKEN)).status).toBe(403);
    expect(await count()).toBe(0);
  }, SLOW);
});

describe("RPT-RT-002 zero day refused", () => {
  it("an all-zero day is 409 zero_day, never stored; a mixed batch stores the good day", async () => {
    const zero = ROWS.map((r) => ({ ...r, day: "2026-11-03", contacted: 0, replies: 0, old_pos: 0, new_pos: r.new_pos === null ? null : 0 }));
    const r = await ingest(zero);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Body).error).toBe("zero_day");
    expect(await count()).toBe(0);
    const mixed = (await (await ingest([...zero, ...ROWS])).json()) as Body;
    expect(mixed.stored).toEqual(["2026-11-02"]);
    expect(mixed.refused).toEqual([{ day: "2026-11-03", reason: "zero_day" }]);
    expect(await count()).toBe(7);
  }, SLOW);
});

describe("RPT-RT-003 upsert by (day, company)", () => {
  it("a re-ingest updates in place; sub-rows are stored marked", async () => {
    await ingest(ROWS.map((r) => ({ ...r, contacted: r.contacted + 1 })));
    const sub = { day: "2026-11-02", company: "NEW · CloudPeak", parent: "Westpeak", contacted: 40, replies: 1, old_pos: 0, new_pos: 0, sent: 80, bounced: 1 };
    expect((await ingest([...ROWS, sub])).status).toBe(200);
    expect(await count()).toBe(8);
    const plq = await h.env.DB.prepare("SELECT contacted FROM sdr_daily_report WHERE day='2026-11-02' AND company='PLQ'").first<Body>();
    expect(plq!.contacted).toBe(5027);
    const s = await h.env.DB.prepare("SELECT is_sub, parent, sent FROM sdr_daily_report WHERE company = ?").bind(sub.company).first<Body>();
    expect(s).toEqual({ is_sub: 1, parent: "Westpeak", sent: 80 });
  }, SLOW);
});

describe("RPT-RT-004 Slack text and once-only claim", () => {
  it("GET text = fmt.py; claim returns it once, then 409 already_posted", async () => {
    await ingest(ROWS);
    const t = await call("GET", "/api/reports/lead-contacted?day=2026-11-02&format=slack");
    expect(await t.text()).toBe(readFileSync(join(FX, "lead-contacted-2026-11-02.txt"), "utf8"));
    const full = await call("GET", "/api/reports/lead-contacted?day=2026-11-02&format=slack&variant=full");
    expect(await full.text()).toBe(readFileSync(join(FX, "lead-contacted-2026-11-02.full.txt"), "utf8"));
    expect((await call("GET", "/api/reports/lead-contacted?day=2026-11-02", undefined, "bad")).status).toBe(403);
    expect((await call("POST", "/api/reports/lead-contacted/claim?day=2026-11-03")).status).toBe(404);
    const c1 = (await (await call("POST", "/api/reports/lead-contacted/claim?day=2026-11-02")).json()) as Body;
    expect(c1.claimed).toBe(true);
    const c2 = await call("POST", "/api/reports/lead-contacted/claim?day=2026-11-02");
    expect(c2.status).toBe(409);
    expect(((await c2.json()) as Body).error).toBe("already_posted");
    expect((await call("POST", "/api/reports/lead-contacted/claim?day=2026-11-02", undefined, null)).status).toBe(403);
  }, SLOW);
});

describe("RPT-RT-005 admin only", () => {
  it("member gets 403 admin_required on every reports route; no session 401", async () => {
    await ingest(ROWS);
    for (const p of ["/api/reports/daily", "/api/reports/trend", "/api/reports/bookings", "/api/reports/lead-contacted?day=2026-11-02"]) {
      const r = await h.api("GET", p, { cookie: member });
      expect(r.status, p).toBe(403);
      expect(((await r.json()) as Body).error).toBe("admin_required");
    }
    expect((await h.api("GET", "/api/reports/daily")).status).toBe(401);
    const d = (await (await h.api("GET", "/api/reports/daily?day=2026-11-02", { cookie: admin })).json()) as Body;
    // Pedro 2026-11-03: totals cover PelicanIQ + Westpeak/CloudPeak + Inlume only.
    expect(d.totals.values).toEqual({ contacted: 8770, replies: 364, old_pos: 96, new_pos: 73 });
    expect((d.companies as Body[]).map((c) => c.label)).toEqual(["PelicanIQ", "Westpeak/CloudPeak", "Inlume"]);
  }, SLOW);
});

describe("RPT-RT-006 partial (live) current day", () => {
  it("live rows are flagged partial, never claimable, replaced by the final ingest, and never overwrite final rows", async () => {
    const live = (rows: unknown[]) => call("POST", "/api/ingest/daily-report", { rows, source: "live" });
    const day = ROWS[0].day as string;
    expect((await live(ROWS.map((r) => ({ ...r, contacted: 5 })))).status).toBe(200);
    let d = (await (await h.api("GET", `/api/reports/daily?day=${day}`, { cookie: admin })).json()) as Body;
    expect(d.partial).toBe(true);
    const tr = (await (await h.api("GET", `/api/reports/trend?days=7&to=${day}`, { cookie: admin })).json()) as Body;
    expect(tr.partial_days).toEqual([day]);
    expect((await call("POST", `/api/reports/lead-contacted/claim?day=${day}`)).status).toBe(404);   // claim.sh -> exit 4, retry later
    expect((await ingest(ROWS)).status).toBe(200);                                                    // final (bq) ingest
    d = (await (await h.api("GET", `/api/reports/daily?day=${day}`, { cookie: admin })).json()) as Body;
    expect(d.partial).toBe(false);
    expect((await live(ROWS.map((r) => ({ ...r, contacted: 1 })))).status).toBe(200);                // a late live push...
    const n = await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_daily_report WHERE source = 'live'").first<{ n: number }>();
    expect(n!.n).toBe(0);                                                                             // ...changes nothing
    expect((await call("POST", `/api/reports/lead-contacted/claim?day=${day}`)).status).toBe(200);
  }, SLOW);
});

describe("RPT-RT-007 trend grain (2026-11-30)", () => {
  it("grain=week/month bucket the stored days; `days` still works; grain defaults to day", async () => {
    const day = (d: string, k: number) => ROWS.filter((r) => ["PLQ", "Westpeak", "Inlume"].includes(r.company)).map((r) => ({ ...r, day: d, contacted: r.contacted * k }));
    // 2026-11-02 is a Monday: its Sunday week start is 2026-11-01.
    await ingest([...day("2026-11-01", 1), ...day("2026-11-02", 2)]);
    const get = async (q: string) => (await (await h.api("GET", `/api/reports/trend?${q}`, { cookie: admin })).json()) as Body;
    const dflt = await get("n=7&to=2026-11-02");
    expect(dflt.grain).toBe("day");
    // Only 11-01 and 11-02 hold data; the leading empty days are dropped (RPT-U-006).
    expect(dflt.labels).toEqual(["11-01", "11-02"]);
    const wk = await get("grain=week&n=4&to=2026-11-02");
    expect(wk.grain).toBe("week");
    expect(wk.buckets.map((b: Body) => b.start)).toEqual(["2026-11-01"]);   // leading empty weeks dropped
    expect(wk.buckets[0]).toMatchObject({ end: "2026-11-07", days: 2, partial: true });
    const base = ROWS.filter((r) => ["PLQ", "Westpeak", "Inlume"].includes(r.company)).reduce((n, r) => n + r.contacted, 0);
    expect(wk.buckets[0].values.contacted).toBe(base * 3);          // 1× on Sunday + 2× on Monday
    const mo = await get("grain=month&n=3&to=2026-11-02");
    expect(mo.buckets.map((b: Body) => b.start)).toEqual(["2026-11-01"]);
    expect(mo.buckets[0].values.contacted).toBe(base * 3);
    const old = await get("days=7&to=2026-11-02");                  // 2026-11-03 callers keep working
    expect(old.grain).toBe("day");
    expect(old.days).toEqual(["2026-11-01", "2026-11-02"]);
    const bad = await get("grain=decade&n=3&to=2026-11-02");        // unknown grain -> day
    expect(bad.grain).toBe("day");
    const capped = await get("grain=day&n=999&to=2026-11-02");      // n is clamped
    expect(capped.n).toBeLessThanOrEqual(180);
  }, SLOW);
});
