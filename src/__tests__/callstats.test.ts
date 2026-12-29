// Dialer ingest (2026-11-13): CALLD-* on the real router + D1.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildDialRows } from "../callstats";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";

const TOKEN = "test-ph-dials-token";
const SLOW = 30_000;
let h: AuthHarness;
const post = (body: unknown, token: string | null = TOKEN) => h.fetch(new Request(`${ORIGIN}/api/ingest/call-stats`, {
  method: "POST",
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
  body: JSON.stringify(body),
}));
const rows = async () => (await h.env.DB.prepare("SELECT day, co, dialed, connected, booked FROM sdr_call_stats ORDER BY day, co").all()).results;

beforeEach(async () => { h = await createAuthHarness(); h.env.CALL_STATS_TOKEN = TOKEN; });
afterEach(async () => { await h.dispose(); });

describe("CALLD-001 ingest auth fails closed", () => {
  it("no bearer, wrong bearer, unset secret: 401, nothing stored", async () => {
    const body = { rows: [{ day: "2026-11-13", co: "WP", dialed: 1, connected: 1, booked: 0 }] };
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, "nope")).status).toBe(401);
    h.env.CALL_STATS_TOKEN = undefined;
    expect((await post(body, TOKEN)).status).toBe(401);
    expect(await rows()).toEqual([]);
  }, SLOW);
});

describe("CALLD-002 upsert replaces and validates", () => {
  it("replaces (day, co); a bad row rejects the whole body", async () => {
    let r = await post({ rows: [{ day: "2026-11-13", co: "WP", dialed: 213, connected: 39, booked: 3 }, { day: "2026-11-13", co: "INV", dialed: 5, connected: 1, booked: 0 }] });
    expect(await r.json()).toEqual({ ok: true, upserted: 2 });
    r = await post({ rows: [{ day: "2026-11-13", co: "WP", dialed: 250, connected: 40, booked: 4 }] });
    expect(r.status).toBe(200);
    expect(await rows()).toEqual([
      { day: "2026-11-13", co: "INV", dialed: 5, connected: 1, booked: 0 },
      { day: "2026-11-13", co: "WP", dialed: 250, connected: 40, booked: 4 },
    ]);
    expect((await post({ rows: [{ day: "2026-11-12", co: "WP", dialed: 1, connected: 0, booked: 0 }, { day: "x", co: "WP", dialed: 1, connected: 0, booked: 0 }] })).status).toBe(400);
    expect((await post({ rows: [{ day: "2026-11-12", co: "ZZ", dialed: 1, connected: 0, booked: 0 }] })).status).toBe(400);
    expect((await post({ rows: Array.from({ length: 201 }, () => ({ day: "2026-11-12", co: "WP", dialed: 1, connected: 0, booked: 0 })) })).status).toBe(400);
    expect((await post({ rows: [] })).status).toBe(200);
    expect((await rows()).length).toBe(2);
  }, SLOW);
});

describe("CALLD-003 dial grid rows", () => {
  it("dash for missing days, connect rate and dials per booking", () => {
    const days = ["2026-11-09", "2026-11-10"];
    const g = Object.fromEntries(buildDialRows(days, [
      { day: "2026-11-09", co: "WP", dialed: 200, connected: 40, booked: 3 },
      { day: "2026-11-09", co: "OTHER", dialed: 50, connected: 10, booked: 0 },
    ], { wp: [8, 1], plq: [0, 0], inv: [0, 0] }).map((r) => [r.label, r]));
    expect(g["Total Dialed"].days).toEqual([250, null]);
    expect(g["WP Dialed"].total).toBe(200);
    expect(g["Connect rate"].days).toEqual([20, null]);
    expect(g["WP Dials per booking"].days).toEqual([25, null]);
    expect(g["WP Dials per booking"].total).toBe(22.2);
    expect(g["PLQ Dials per booking"].days).toEqual([null, null]);
  });
});
